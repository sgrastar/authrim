import { describe, expect, it } from 'vitest';
import {
  buildGuidedAnswers,
  certificatesIssued,
  GUIDED_ENVIRONMENT_NAME,
  GUIDED_PROFILE,
  guidedBlockedGroup,
  guidedDnsFacts,
  guidedRemainingSteps,
  guidedSummaryItems,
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
    expect(resolveFinalizeWrites(progress())).toBe('administration');
    expect(resolveFinalizeWrites(progress({ writes: 'none' }), 'settings')).toBe('none');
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
});
