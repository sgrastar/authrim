import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import en from '../i18n/locales/en.js';
import ja from '../i18n/locales/ja.js';
import {
  AWS_GUIDED_DATABASE_CLASSES,
  DEFAULT_GUIDED_DATABASE_CLASS,
  guidedCapacity,
  type AwsGuidedDatabaseClass,
  AWS_GUIDED_WRITES,
  buildGuidedAnswers,
  DEFAULT_GUIDED_WRITES,
  certificatesIssued,
  deriveArguments,
  GUIDED_ENVIRONMENT_NAME,
  guidedHostRoles,
  guidedManualHosts,
  GUIDED_PROFILE,
  guidedBlockedGroup,
  guidedDnsFacts,
  guidedRemainingSteps,
  guidedSummaryItems,
  guidedSummaryTable,
  guidedWebBlockedGroup,
  isTenantNotReadyCode,
  GUIDED_RUN_STAGES,
  hostRecordRows,
  manualRecordRows,
  readAdminState,
  readGuidedProgress,
  readIssuedLink,
  resolveFinalizeWrites,
  resolveGuidedHosts,
  savedGuidedFacts,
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

  it('offers the database classes and numbers the engine derives', async () => {
    const engine = (await import(
      // @ts-expect-error plain script of another package, no types
      '../../../ar-runtime-aws/scripts/setup-capacity.mjs'
    )) as {
      DATABASE_CLASS_MEMORY: Record<string, number>;
      DEFAULT_DATABASE_CLASS: string;
      capacityFor: (name: string) => Record<string, number | string>;
    };
    expect(Object.keys(AWS_GUIDED_DATABASE_CLASSES)).toEqual(
      Object.keys(engine.DATABASE_CLASS_MEMORY)
    );
    expect(DEFAULT_GUIDED_DATABASE_CLASS).toBe(engine.DEFAULT_DATABASE_CLASS);
    for (const name of Object.keys(AWS_GUIDED_DATABASE_CLASSES))
      expect(engine.capacityFor(name)).toMatchObject(
        guidedCapacity(name as AwsGuidedDatabaseClass)
      );
  });

  it('writes the database class into the answers for RDS PostgreSQL only', () => {
    const input = {
      name: 'prod',
      region: 'ap-northeast-1',
      profile: 'admin',
      host: 'console.example.com',
      layer: 30,
      caPath: '/x/rds-ca.pem',
      databaseClass: 'db.t4g.medium' as const,
    };
    expect(buildGuidedAnswers({ ...input, database: 'postgresql' })).toMatchObject({
      databaseClass: 'db.t4g.medium',
    });
    expect(buildGuidedAnswers({ ...input, database: 'aurora-postgresql' })).not.toHaveProperty(
      'databaseClass'
    );
  });

  it('shows the sizing of a configured environment in one line, and none without a class', () => {
    const facts = (parameters: Record<string, string>) =>
      savedGuidedFacts(
        { consoleOrigin: 'https://console.example.com', database: 'postgresql' },
        { stacks: { foundation: { name: 'prod', parameters } } },
        progress()
      );
    const line = (parameters: Record<string, string>) =>
      guidedSummaryItems({ ...facts(parameters), caDigest: 'abc' }, 'prod').find(
        (item) => item.key === 'awsGuided.summary.capacity'
      );
    expect(line({ DatabaseInstanceClass: 'db.t4g.small' })?.params).toEqual({
      databaseClass: 'db.t4g.small',
      n: 11,
      rate: 22,
      burst: 22,
      ui: 20,
    });
    expect(line({})).toBeUndefined();
    expect(
      guidedSummaryTable(
        { ...facts({ DatabaseInstanceClass: 'db.t4g.micro' }), caDigest: 'abc' },
        'prod'
      ).rows
    ).toContainEqual(expect.objectContaining({ label: 'awsWeb.summary.capacity' }));
  });

  it('reads the sizing from status only when every value is well formed', () => {
    const capacity = guidedCapacity('db.t4g.small');
    expect(readGuidedProgress({ capacity }).capacity).toEqual(capacity);
    expect(
      readGuidedProgress({ capacity: { ...capacity, apiRateLimit: 'x' } }).capacity
    ).toBeUndefined();
    expect(readGuidedProgress({}).capacity).toBeUndefined();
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
    // The sign-in side is last: the administrator steps never wait for it.
    expect(guidedRemainingSteps(progress())).toEqual([
      'infrastructure',
      'signing-keys',
      'enrolment',
      'close-admin',
      'finalize',
      'tenant',
    ]);
    expect(
      guidedRemainingSteps(progress({ run: 'complete', console: 'inProgress', signingKeys: true }))
    ).toEqual(['infrastructure', 'enrolment', 'close-admin', 'finalize', 'tenant']);
    expect(
      guidedRemainingSteps(progress({ run: 'complete', signingKeys: true, enrolled: true }))
    ).toEqual(['close-admin', 'finalize', 'tenant']);
    expect(
      guidedRemainingSteps(
        progress({ run: 'complete', signingKeys: true, closed: true, finalized: 'complete' })
      )
    ).toEqual(['tenant']);
    expect(
      guidedRemainingSteps(
        progress({
          run: 'complete',
          signingKeys: true,
          closed: true,
          finalized: 'complete',
          tenant: 'complete',
        })
      )
    ).toEqual([]);
    expect(readGuidedProgress({ steps: { tenant: 'blocked' } })).toMatchObject({
      tenant: 'blocked',
    });
    expect(resolveFinalizeWrites(progress())).toBe('tenants');
    expect(resolveFinalizeWrites(progress(), 'directory')).toBe('directory');
    expect(resolveFinalizeWrites(progress({ writes: 'none' }), 'settings')).toBe('none');
    // An environment finalized before the default changed keeps its write set.
    expect(resolveFinalizeWrites(progress({ writes: 'administration' }))).toBe('administration');
    expect(readGuidedProgress({ writes: 'clients' }).writes).toBe('clients');
    expect(readGuidedProgress({ writes: 'directory' }).writes).toBe('directory');
    // The choice saved at configure: after one already started and an explicit one, before the
    // default.
    const saved = readGuidedProgress({ requestedWrites: 'clients' });
    expect(saved.requestedWrites).toBe('clients');
    expect(resolveFinalizeWrites(saved)).toBe('clients');
    expect(resolveFinalizeWrites(saved, 'users')).toBe('users');
    expect(resolveFinalizeWrites({ ...saved, writes: 'settings' }, 'users')).toBe('settings');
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
      // Both always written: the issuer on the console host, the login screen on the issuer's.
      issuerOrigin: 'https://console.example.com',
      loginUiOrigin: 'https://console.example.com',
      webAdapterLayerVersion: 30,
      database: 'postgresql',
      caBundlePath: '/x/rds-ca.pem',
    });
    expect(
      buildGuidedAnswers({
        name: 'prod',
        region: 'ap-northeast-1',
        profile: 'admin',
        host: 'console.example.com',
        issuerHost: 'auth.example.com',
        layer: 30,
        database: 'postgresql',
        caPath: '/x/rds-ca.pem',
      })
    ).toMatchObject({
      issuerOrigin: 'https://auth.example.com',
      loginUiOrigin: 'https://auth.example.com',
    });
    expect(deriveArguments('admin', 'ap-northeast-1', 'console.example.com')).toEqual([
      '--bootstrap-profile',
      'admin',
      '--region',
      'ap-northeast-1',
      '--console-host',
      'console.example.com',
    ]);
    expect(
      deriveArguments('admin', undefined, 'console.example.com', {
        issuerHost: 'auth.example.com',
        loginHost: 'login.example.com',
      })
    ).toEqual([
      '--bootstrap-profile',
      'admin',
      '--console-host',
      'console.example.com',
      '--issuer-host',
      'auth.example.com',
      '--login-host',
      'login.example.com',
    ]);
    // Hosts that equal the console host are its default: not sent; nothing without a console host.
    expect(
      deriveArguments('admin', undefined, 'console.example.com', {
        issuerHost: 'console.example.com',
      })
    ).not.toContain('--issuer-host');
    expect(
      deriveArguments('admin', undefined, 'console.example.com', {
        issuerHost: 'console.example.com',
        loginHost: 'console.example.com',
      })
    ).not.toContain('--login-host');
    // With the issuer elsewhere the engine's default login host is the issuer's: the console host
    // is named.
    expect(
      deriveArguments('admin', undefined, 'console.example.com', {
        issuerHost: 'auth.example.com',
        loginHost: 'console.example.com',
      }).slice(-4)
    ).toEqual(['--issuer-host', 'auth.example.com', '--login-host', 'console.example.com']);
    expect(deriveArguments('admin', undefined, undefined, { issuerHost: 'a.example.com' })).toEqual(
      ['--bootstrap-profile', 'admin']
    );
    expect(guidedDnsFacts({ dns: 'automatic', hostedZone: { name: 'example.com' } })).toEqual({
      dns: 'route53',
      zone: 'example.com',
    });
    expect(guidedDnsFacts({ dns: 'manual' })).toEqual({ dns: 'manual' });
    expect(guidedDnsFacts({})).toEqual({ dns: 'unknown' });
  });

  it('resolves the host layout with its defaults and names the roles of every layout', () => {
    expect(resolveGuidedHosts({ host: 'c.example.com' })).toEqual({
      consoleHost: 'c.example.com',
      issuerHost: 'c.example.com',
      loginHost: 'c.example.com',
    });
    expect(resolveGuidedHosts({ host: 'c.example.com', issuerHost: 'i.example.com' })).toEqual({
      consoleHost: 'c.example.com',
      issuerHost: 'i.example.com',
      loginHost: 'i.example.com',
    });
    const layout = (issuerHost: string, loginHost: string) =>
      guidedHostRoles({ consoleHost: 'c.example.com', issuerHost, loginHost });
    expect(layout('c.example.com', 'c.example.com')).toEqual([
      { host: 'c.example.com', roles: ['admin', 'issuer', 'login'] },
    ]);
    expect(layout('c.example.com', 'l.example.com')).toEqual([
      { host: 'c.example.com', roles: ['admin', 'issuer'] },
      { host: 'l.example.com', roles: ['login'] },
    ]);
    expect(layout('i.example.com', 'i.example.com')).toEqual([
      { host: 'c.example.com', roles: ['admin'] },
      { host: 'i.example.com', roles: ['issuer', 'login'] },
    ]);
    expect(layout('i.example.com', 'l.example.com')).toEqual([
      { host: 'c.example.com', roles: ['admin'] },
      { host: 'i.example.com', roles: ['issuer'] },
      { host: 'l.example.com', roles: ['login'] },
    ]);
    expect(layout('i.example.com', 'c.example.com')).toEqual([
      { host: 'c.example.com', roles: ['admin', 'login'] },
      { host: 'i.example.com', roles: ['issuer'] },
    ]);
    // A saved environment's hosts: its origins, the defaults for an older answers file.
    const facts = (answers: Record<string, unknown>) => savedGuidedFacts(answers, {}, progress());
    expect(facts({ consoleOrigin: 'https://c.example.com' })).not.toHaveProperty('issuerHost');
    expect(
      facts({
        consoleOrigin: 'https://c.example.com',
        issuerOrigin: 'https://i.example.com',
        loginUiOrigin: 'https://i.example.com',
      })
    ).toMatchObject({ host: 'c.example.com', issuerHost: 'i.example.com' });
    expect(
      facts({
        consoleOrigin: 'https://c.example.com',
        issuerOrigin: 'https://i.example.com',
        loginUiOrigin: 'https://c.example.com',
      })
    ).toMatchObject({
      host: 'c.example.com',
      issuerHost: 'i.example.com',
      loginHost: 'c.example.com',
    });
  });

  it('reads every host of a domain result: certificates, manual records, the later login host', () => {
    const domain = {
      status: 'manual',
      host: 'c.example.com',
      certificates: { regional: 'ISSUED', global: 'ISSUED' },
      records: [{ name: '_a.c.example.com', type: 'CNAME', value: 'x' }],
      hosts: [
        {
          host: 'c.example.com',
          roles: ['admin'],
          mode: 'route53',
          certificates: { regional: 'ISSUED', global: 'ISSUED' },
          records: [{ name: '_a.c.example.com', type: 'CNAME', value: 'x' }],
        },
        {
          host: 'i.example.com',
          roles: ['issuer'],
          mode: 'manual',
          certificates: { global: 'PENDING_VALIDATION' },
          records: [
            { name: '_b.i.example.com', type: 'CNAME', value: 'y' },
            { name: 'i.example.com', type: 'A', alias: 'd2.cloudfront.net' },
          ],
        },
        {
          host: 'l.example.com',
          roles: ['login'],
          mode: 'manual',
          certificates: { global: 'ISSUED' },
          records: [
            { name: '_c.l.example.com', type: 'CNAME', value: 'z' },
            { name: '_b.i.example.com', type: 'CNAME', value: 'y' },
          ],
        },
        { host: 'not a host', roles: [], certificates: {} },
      ],
    };
    // Only the manual hosts' records, each once; the Route 53 host's are created automatically.
    expect(guidedManualHosts(domain)).toEqual(['i.example.com', 'l.example.com']);
    expect(manualRecordRows(domain)).toEqual([
      { name: '_b.i.example.com', type: 'CNAME', value: 'y' },
      { name: 'i.example.com', type: 'A', value: 'd2.cloudfront.net' },
      { name: '_c.l.example.com', type: 'CNAME', value: 'z' },
    ]);
    expect(hostRecordRows(domain, ['i.example.com', 'l.example.com'])).toEqual([
      { name: 'i.example.com', type: 'A', value: 'd2.cloudfront.net' },
    ]);
    // Every host's certificate counts, the login host's included.
    expect(certificatesIssued(domain)).toBe(false);
    const issued = {
      ...domain,
      hosts: domain.hosts.map((entry) => ({ ...entry, certificates: { global: 'ISSUED' } })),
    };
    expect(certificatesIssued(issued)).toBe(true);
    // An older engine without `hosts`: the console host, from the top-level status.
    expect(guidedManualHosts({ status: 'manual', host: 'c.example.com' })).toEqual([
      'c.example.com',
    ]);
    expect(guidedManualHosts({ status: 'route53', host: 'c.example.com' })).toEqual([]);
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

  it('names the host layout, the pre-sign-in environment and the sign-in side refusals', () => {
    expect(guidedBlockedGroup('aws_setup_guided_multi_tenant_unsupported')).toBe('hostLayout');
    expect(guidedBlockedGroup('aws_setup_guided_environment_predates_oidc')).toBe('predatesOidc');
    expect(guidedBlockedGroup('aws_setup_environment_predates_template_store')).toBe(
      'predatesTemplateStore'
    );
    expect(guidedBlockedGroup('aws_setup_environment_predates_egress_relay')).toBe(
      'predatesEgressRelay'
    );
    for (const code of [
      'aws_tenant_bootstrap_conflict',
      'aws_login_flow_profile_invalid',
      'aws_human_verification_unavailable',
      'aws_par_required_mismatch',
      'aws_event_outbox_unavailable',
      'aws_registration_policy_invalid',
      'token_family_id_invalid',
      'signing_keys_unavailable',
      'oidc_protocol_surface_invalid',
      'tenant_bootstrap_incomplete',
    ]) {
      expect(guidedBlockedGroup(code), code).toBe('tenantNotReady');
      expect(guidedWebBlockedGroup(code), code).toBe('tenantNotReady');
    }
    for (const code of [
      'aws_tenant_',
      'aws_tenantx',
      'tenant_bootstrap_incomplete_x',
      'AWS_TENANT_X',
    ])
      expect(guidedBlockedGroup(code), code).toBeUndefined();
    expect(guidedWebBlockedGroup('aws_setup_guided_tenant_status_invalid')).toBe('unexpectedAws');
    expect(guidedWebBlockedGroup('aws_kms_endpoint_required')).toBe('internal');
    // The existing sign-in code keeps its own group.
    expect(guidedBlockedGroup('aws_setup_login_required')).toBe('login');
    for (const messages of [en, ja])
      for (const group of [
        'hostLayout',
        'predatesOidc',
        'predatesTemplateStore',
        'predatesEgressRelay',
        'tenantNotReady',
      ])
        expect(messages).toHaveProperty([`awsGuided.blocked.${group}`]);
    // The terminal message names the code to report.
    expect(en['awsGuided.blocked.tenantNotReady']).toContain('{{code}}');
    expect(ja['awsGuided.blocked.tenantNotReady']).toContain('{{code}}');
  });

  it("words every code of the runtime's tenant, signing-key and readiness list as the sign-in side's", () => {
    // The runtime's one list (literals only), read as text: this package does not build it.
    const list = readFileSync(
      new URL('../../../ar-runtime-aws/src/maintenance/tenant-action-codes.ts', import.meta.url),
      'utf8'
    );
    const codes = [...list.matchAll(/^\s+'([a-z][a-z0-9_]+)',$/gmu)].map((match) => match[1]);
    expect(codes.length).toBeGreaterThan(50);
    for (const code of [
      'aws_tenant_deployment_mismatch',
      'tenant_phase_unavailable',
      'aws_passkey_settings_missing',
      'aws_signing_keys_kms_key_not_configured',
      'signing_keys_unavailable',
    ])
      expect(codes).toContain(code);
    for (const code of codes) {
      expect(guidedBlockedGroup(code as string), code).toBe('tenantNotReady');
      expect(guidedWebBlockedGroup(code as string), code).toBe('tenantNotReady');
    }
    // The maintenance job's KMS and key readiness codes are the sign-in side's; the setup-time
    // refusal for a missing KMS key keeps its own message.
    for (const code of ['signing_keys_unavailable', 'aws_signing_keys_state_decrypt_failed'])
      expect(guidedWebBlockedGroup(code), code).toBe('tenantNotReady');
    expect(guidedBlockedGroup('aws_kms_endpoint_required')).toBeUndefined();
    expect(guidedWebBlockedGroup('aws_kms_endpoint_required')).toBe('internal');
    expect(isTenantNotReadyCode('aws_kms_endpoint_required')).toBe(false);
  });

  it('refuses environment names ending in a stack suffix, the edge stack included', () => {
    for (const name of ['prod-edge', 'prod-console', 'prod-db'])
      expect(GUIDED_ENVIRONMENT_NAME.test(name), name).toBe(false);
    for (const name of ['prod', 'edge', 'prod-edges', 'edge-prod'])
      expect(GUIDED_ENVIRONMENT_NAME.test(name), name).toBe(true);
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
    // The issuer and the login screen, their defaults filled in.
    expect(lines).toContain('awsGuided.summary.issuer{"url":"https://console.example.com"}');
    expect(lines).toContain('awsGuided.summary.login{"url":"https://console.example.com"}');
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
    const separate = guidedSummaryTable(
      {
        account: '123456789012',
        region: 'ap-northeast-1',
        host: 'console.example.com',
        issuerHost: 'auth.example.com',
        loginHost: 'login.example.com',
        database: 'postgresql',
        layer: 30,
        caPath: '/x/rds-ca.pem',
        caDigest: 'abc',
        dns: 'manual',
        stacks: [],
      },
      'prod'
    );
    expect(separate.rows).toEqual(
      expect.arrayContaining([
        { label: 'awsWeb.summary.console', value: 'https://console.example.com' },
        { label: 'awsWeb.summary.issuer', value: 'https://auth.example.com' },
        { label: 'awsWeb.summary.login', value: 'https://login.example.com' },
      ])
    );
    expect(table.rows).toContainEqual({
      label: 'awsWeb.summary.dns',
      valueKey: 'awsWeb.summary.dns.automatic',
      valueParams: { zone: 'example.com' },
    });
    // The management features the console will have once setup finishes, in plain words.
    expect(table.rows).toContainEqual({
      label: 'awsWeb.summary.writes',
      valueKey: 'awsGuided.final.writes.tenants',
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

  it('words the login UI secret refusals and the packaging lock, in the terminal and the wizard', () => {
    const cases: [string, string][] = [
      ['aws_setup_guided_login_ui_secret_conflict', 'secretConflict'],
      ['aws_setup_guided_login_ui_secret_response_invalid', 'unexpectedAws'],
      ['aws_setup_guided_package_build_locked', 'packageBuildLocked'],
      ['aws_setup_guided_package_build_lock_stale', 'packageBuildLockStale'],
    ];
    for (const [code, group] of cases) {
      expect(guidedWebBlockedGroup(code), code).toBe(group);
      for (const messages of [en, ja])
        expect(messages[`awsWeb.blocked.${group}` as keyof typeof messages], code).toBeTruthy();
    }
    // The conflict is said in the terminal too, and names the secret; nothing is deleted blindly.
    expect(guidedBlockedGroup('aws_setup_guided_login_ui_secret_conflict')).toBe('secretConflict');
    expect(en['awsGuided.blocked.secretConflict']).toContain('<name>-login-ui-secret');
    expect(en['awsGuided.blocked.secretConflict']).toContain('nothing uses it');
    expect(ja['awsGuided.blocked.secretConflict']).toContain('<環境名>-login-ui-secret');
    expect(en['awsGuided.blocked.packageBuildLockStale']).toContain('.authrim/package-build.lock');
  });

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
