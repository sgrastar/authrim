import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import en from '../i18n/locales/en.js';
import ja from '../i18n/locales/ja.js';
import {
  AWS_GUIDED_WRITES,
  buildGuidedAnswers,
  DEFAULT_GUIDED_WRITES,
  certificatesIssued,
  GUIDED_ENVIRONMENT_NAME,
  GUIDED_PROFILE,
  guidedBlockedGroup,
  guidedDnsFacts,
  guidedRemainingSteps,
  guidedSummaryItems,
  guidedSummaryTable,
  guidedWebBlockedGroup,
  GUIDED_RUN_STAGES,
  hostRecordRows,
  readAdminState,
  readGuidedProgress,
  readIssuedLink,
  resolveFinalizeWrites,
  shouldAskForRecordsAgain,
  translateGuidedText,
  type GuidedProgress,
} from '../core/aws-guided-steps.js';

const progress = (steps: Partial<GuidedProgress> = {}): GuidedProgress => ({
  run: 'absent',
  signingKeys: false,
  issueAdmin: false,
  enrolled: false,
  closed: false,
  finalized: 'absent',
  ...steps,
});

describe('guided AWS setup: shared steps', () => {
  it('uses the engine environment name rule', async () => {
    const engine = (await import(
      // @ts-expect-error plain script of another package, no types
      '../../../ar-runtime-aws/scripts/setup-execution-plan.mjs'
    )) as { ENVIRONMENT_NAME: RegExp };
    expect(GUIDED_ENVIRONMENT_NAME.source).toBe(engine.ENVIRONMENT_NAME.source);
  });

  it('accepts profile names but never an option-like value', () => {
    for (const value of ['default', 'admin', 'my.profile_1', 'a@b'])
      expect(GUIDED_PROFILE.test(value), value).toBe(true);
    for (const value of ['-x', '--region', '', 'a b', 'a/b', 'x'.repeat(129)])
      expect(GUIDED_PROFILE.test(value), value).toBe(false);
  });

  it('reads status and lists what is left, in order', () => {
    expect(readGuidedProgress({})).toEqual(progress());
    expect(
      readGuidedProgress({ writes: 'settings', steps: { run: 'complete', signingKeys: true } })
    ).toEqual(progress({ run: 'complete', signingKeys: true, writes: 'settings' }));
    expect(readGuidedProgress({ writes: 'everything' }).writes).toBeUndefined();
    expect(guidedRemainingSteps(progress())).toEqual([
      'infrastructure',
      'signing-keys',
      'enrolment',
      'close-admin',
      'finalize',
    ]);
    expect(
      guidedRemainingSteps(progress({ run: 'complete', console: 'inProgress', signingKeys: true }))
    ).toEqual(['infrastructure', 'enrolment', 'close-admin', 'finalize']);
    expect(
      guidedRemainingSteps(progress({ run: 'complete', signingKeys: true, enrolled: true }))
    ).toEqual(['close-admin', 'finalize']);
    expect(
      guidedRemainingSteps(
        progress({ run: 'complete', signingKeys: true, closed: true, finalized: 'complete' })
      )
    ).toEqual([]);
    expect(resolveFinalizeWrites(progress())).toBe('clients');
    expect(resolveFinalizeWrites(progress(), 'directory')).toBe('directory');
    expect(resolveFinalizeWrites(progress({ writes: 'none' }), 'settings')).toBe('none');
    // An environment finalized before the default changed keeps its write set.
    expect(resolveFinalizeWrites(progress({ writes: 'administration' }))).toBe('administration');
    expect(readGuidedProgress({ writes: 'clients' }).writes).toBe('clients');
    expect(readGuidedProgress({ writes: 'directory' }).writes).toBe('directory');
    // The choice saved at configure: after one already started and an explicit one, before the
    // default.
    const saved = readGuidedProgress({ requestedWrites: 'users' });
    expect(saved.requestedWrites).toBe('users');
    expect(resolveFinalizeWrites(saved)).toBe('users');
    expect(resolveFinalizeWrites(saved, 'clients')).toBe('clients');
    expect(resolveFinalizeWrites({ ...saved, writes: 'settings' }, 'clients')).toBe('settings');
    expect(readGuidedProgress({ requestedWrites: 'everything' })).not.toHaveProperty(
      'requestedWrites'
    );
  });

  it('builds the derive arguments, the answers and the DNS facts', () => {
    expect(
      buildGuidedAnswers({
        name: 'prod',
        region: 'ap-northeast-1',
        profile: 'admin',
        host: 'console.example.com',
        layer: 30,
        database: 'postgresql',
        caPath: '/x/rds-ca.pem',
      })
    ).toEqual({
      name: 'prod',
      region: 'ap-northeast-1',
      bootstrapProfile: 'admin',
      consoleOrigin: 'https://console.example.com',
      webAdapterLayerVersion: 30,
      database: 'postgresql',
      caBundlePath: '/x/rds-ca.pem',
    });
    expect(guidedDnsFacts({ dns: 'automatic', hostedZone: { name: 'example.com' } })).toEqual({
      dns: 'route53',
      zone: 'example.com',
    });
    expect(guidedDnsFacts({ dns: 'manual' })).toEqual({ dns: 'manual' });
    expect(guidedDnsFacts({})).toEqual({ dns: 'unknown' });
  });

  it('decides the certificate and record polling like the terminal', () => {
    const pending = { certificates: { regional: 'PENDING_VALIDATION' }, records: [] };
    expect(certificatesIssued(pending)).toBe(false);
    expect(certificatesIssued({ certificates: { a: 'ISSUED', b: 'ISSUED' } })).toBe(true);
    expect(shouldAskForRecordsAgain(pending, 0)).toBe(true);
    expect(shouldAskForRecordsAgain(pending, 12)).toBe(false);
    expect(
      shouldAskForRecordsAgain(
        { ...pending, records: [{ name: 'a', type: 'CNAME', value: 'b' }] },
        0
      )
    ).toBe(false);
    expect(
      hostRecordRows(
        {
          records: [
            { name: '_x.console.example.com', type: 'CNAME', value: 'v' },
            { name: 'console.example.com', type: 'A', alias: 'd.cloudfront.net' },
          ],
        },
        'console.example.com'
      )
    ).toEqual([{ name: 'console.example.com', type: 'A', value: 'd.cloudfront.net' }]);
  });

  it('reads the administrator state and the issued link', () => {
    expect(readAdminState({ enrolled: false, pendingToken: true, pendingExpiresAt: 5 })).toEqual({
      enrolled: false,
      pending: true,
      expiresAt: 5,
    });
    expect(readAdminState({ enrolled: true, pendingExpiresAt: null })).toEqual({
      enrolled: true,
      pending: false,
    });
    expect(readIssuedLink({ setupUrl: 'https://x/setup', expiresAt: 7 })).toEqual({
      setupUrl: 'https://x/setup',
      expiresAt: 7,
    });
    expect(readIssuedLink({ expiresAt: 7 })).toBeUndefined();
    expect(readIssuedLink({ setupUrl: 'https://x', expiresAt: 'later' })).toBeUndefined();
  });

  it('groups blocked codes for their messages', () => {
    expect(guidedBlockedGroup('aws_setup_login_required')).toBe('login');
    expect(guidedBlockedGroup('aws_setup_guided_interrupted_forced')).toBe('staleLock');
    expect(guidedBlockedGroup('aws_setup_new_code')).toBeUndefined();
  });

  it('names the users refusals: an older environment, and narrowing after users', () => {
    for (const code of [
      'aws_setup_users_requires_new_environment',
      'aws_db_bootstrap_users_requires_new_environment',
    ])
      expect(guidedBlockedGroup(code)).toBe('usersNewEnvironment');
    expect(guidedBlockedGroup('aws_setup_guided_writes_downgrade_unsupported')).toBe(
      'writesDowngrade'
    );
    for (const messages of [en, ja])
      for (const group of ['usersNewEnvironment', 'writesDowngrade'])
        expect(messages).toHaveProperty([`awsGuided.blocked.${group}`]);
  });

  it('describes the summary as translatable lines, including nested keys', () => {
    const items = guidedSummaryItems(
      {
        account: '123456789012',
        region: 'ap-northeast-1',
        host: 'console.example.com',
        database: 'aurora-postgresql',
        layer: 30,
        caPath: '/x/rds-ca.pem',
        caDigest: 'abc',
        dns: 'route53',
        zone: 'example.com',
        stacks: [],
      },
      'prod'
    );
    const translate = (key: string, params?: Record<string, string | number>) =>
      `${key}${params ? JSON.stringify(params) : ''}`;
    const lines = items.map((item) => translateGuidedText(item, translate));
    expect(lines).toContain('awsGuided.summary.database{"database":"awsGuided.database.aurora"}');
    expect(lines).toContain('awsGuided.summary.dnsAutomatic{"zone":"example.com"}');
    expect(lines).toContain('awsGuided.summary.stacksGeneric');
    expect(lines.some((line) => line.startsWith('awsGuided.summary.email'))).toBe(false);
  });

  it('describes the summary as label / value rows for the web, the CA digest in its own row', () => {
    const table = guidedSummaryTable(
      {
        account: '123456789012',
        region: 'ap-northeast-1',
        host: 'console.example.com',
        database: 'postgresql',
        layer: 30,
        caPath: '/x/rds-ca.pem',
        caDigest: 'abc',
        dns: 'route53',
        zone: 'example.com',
        email: 'admin@example.com',
        stacks: [],
      },
      'prod'
    );
    expect(table.note).toBe('awsGuided.summary.identities');
    expect(table.rows.slice(0, 2)).toEqual([
      { label: 'awsWeb.summary.account', value: '123456789012', code: true },
      { label: 'awsWeb.summary.region', value: 'ap-northeast-1', code: true },
    ]);
    expect(table.rows).toContainEqual({
      label: 'awsWeb.summary.dns',
      valueKey: 'awsWeb.summary.dns.automatic',
      valueParams: { zone: 'example.com' },
    });
    // The management features the console will have once setup finishes, in plain words.
    expect(table.rows).toContainEqual({
      label: 'awsWeb.summary.writes',
      valueKey: 'awsGuided.final.writes.clients',
    });
    expect(table.rows).toContainEqual({
      label: 'awsWeb.summary.caDigest',
      value: 'abc',
      code: true,
    });
    // Every label and value key has its text in English and Japanese.
    for (const row of table.rows)
      for (const key of [row.label, row.valueKey].filter((item): item is string => !!item)) {
        expect(en, key).toHaveProperty([key]);
        expect(ja, key).toHaveProperty([key]);
      }
  });
});

describe('guided AWS setup: the engine contract', () => {
  const scripts = new URL('../../../ar-runtime-aws/scripts/', import.meta.url);
  const maintenance = new URL('../../../ar-runtime-aws/src/maintenance/', import.meta.url);

  it("offers the engine's finalize write sets with the same default", async () => {
    const engine = (await import(
      // @ts-expect-error plain script of another package, no types
      '../../../ar-runtime-aws/scripts/setup-guided-phase-two.mjs'
    )) as { FINALIZE_WRITES: string[]; DEFAULT_FINALIZE_WRITES: string };
    expect([...AWS_GUIDED_WRITES]).toEqual(engine.FINALIZE_WRITES);
    expect(DEFAULT_GUIDED_WRITES).toBe(engine.DEFAULT_FINALIZE_WRITES);
    for (const writes of AWS_GUIDED_WRITES)
      for (const messages of [en, ja])
        expect(messages).toHaveProperty([`awsGuided.final.writes.${writes}`]);
  });

  it("lists the run stages exactly as the engine's guidedRunStages", async () => {
    const engine = (await import(
      // @ts-expect-error plain script of another package, no types
      '../../../ar-runtime-aws/scripts/setup-guided.mjs'
    )) as { guidedRunStages: (config: unknown) => string[] };
    expect(engine.guidedRunStages({ freshEnvironment: { console: {} } })).toEqual([
      ...GUIDED_RUN_STAGES,
    ]);
    for (const stage of GUIDED_RUN_STAGES)
      for (const messages of [en, ja]) expect(messages).toHaveProperty([`awsWeb.stage.${stage}`]);
  });

  /**
   * Every `aws_setup_guided_*` and `aws_admin_setup_*` code in the engine's source: the literal
   * codes, the guided scripts' `fail('<code>')` (prefixed `aws_setup_guided_`) and the
   * maintenance's `refuse('<code>')` (prefixed `aws_admin_setup_`). A code built from a variable
   * (`fail(\`x_${y}\`)`) is returned as its fixed beginning plus `*`.
   */
  function engineCodes(): string[] {
    const codes = new Set<string>();
    const sources = (directory: URL) =>
      readdirSync(directory)
        .filter((file) => /\.(mjs|ts)$/u.test(file) && !/\.test(-fake)?\.(mjs|ts)$/u.test(file))
        .map((file) => readFileSync(new URL(file, directory), 'utf8'));
    for (const source of [...sources(scripts), ...sources(maintenance)]) {
      // Codes written out anywhere in the engine (thrown by name, or exported constants).
      for (const match of source.matchAll(/\b(aws_(?:setup_guided|admin_setup)_[a-z0-9_]+)\b/gu))
        if (!match[1]?.endsWith('_')) codes.add(match[1] as string);
      // `fail('<code>')` of a module whose fail prefixes aws_setup_guided_, and the maintenance's
      // `refuse('<code>')` (prefixed aws_admin_setup_).
      const calls: [RegExp, RegExp, string][] = [
        [
          /aws_setup_guided_\$\{code\}/u,
          /\bfail\(['`]([a-z0-9_${}]+)['`]\)/gu,
          'aws_setup_guided_',
        ],
        [/aws_admin_setup_\$\{code\}/u, /\brefuse\('([a-z0-9_]+)'\)/gu, 'aws_admin_setup_'],
      ];
      for (const [owner, call, prefix] of calls) {
        if (!owner.test(source)) continue;
        for (const match of source.matchAll(call)) {
          const body = match[1] as string;
          codes.add(
            body.includes('${')
              ? `${prefix}${body.slice(0, body.indexOf('${'))}*`
              : `${prefix}${body}`
          );
        }
      }
    }
    return [...codes].sort();
  }

  it('words every code the engine can return in the wizard', () => {
    const codes = engineCodes();
    expect(codes.length).toBeGreaterThan(50);
    expect(codes).toContain('aws_admin_setup_pending_admin_conflict');
    expect(codes).toContain('aws_setup_guided_console_output_missing_*');
    expect(codes).toContain('aws_setup_guided_region_mismatch');
    expect(codes).toContain('aws_admin_setup_profile_not_setup');
    expect(codes).toContain('aws_setup_guided_interrupted_forced');
    const unworded = codes.filter((code) => {
      const group = guidedWebBlockedGroup(code.replace(/\*$/u, 'example'));
      if (!group) return true;
      return ![en, ja].every(
        (messages) =>
          `awsWeb.blocked.${group}` in messages || `awsGuided.blocked.${group}` in messages
      );
    });
    expect(unworded).toEqual([]);
    expect(guidedWebBlockedGroup('aws_admin_setup_pending_admin_conflict')).toBe(
      'adminPendingConflict'
    );
    expect(guidedWebBlockedGroup('aws_setup_guided_something_new')).toBeUndefined();
  });
});
