import { describe, expect, it } from 'vitest';
import {
  decideStepUpSettings,
  patchTouchesStepUpSettings,
  stepUpSettingsSummary,
} from '../routes/settings-v2/step-up-settings';

const OVERRIDES = 'security.admin_step_up_overrides';
const ROLES = 'security.admin_step_up_l3_applies_to_roles';
const TOP = 'security.admin_step_up_l3_include_top_rank';
const RANK = 'security.admin_step_up_l3_approver_rank';
const SCOPE = 'security.admin_step_up_l3_approver_scope';
const WINDOW = 'security.admin_step_up_l3_approval_use_window_seconds';
const TTL = 'security.admin_step_up_l3_request_ttl_seconds';
const OPEN = 'security.admin_step_up_l3_max_open_requests';

const decide = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  decideStepUpSettings({ scopeType: 'tenant', before, after, inherited: {} });
const RELAX = { kind: 'gate', operation: 'admin_step_up.policy.relax' };

describe('what counts as relaxing the two-person approval policy', () => {
  it.each([
    [
      'an override lowered from L3 to L2',
      { [OVERRIDES]: { 'tenant.delete': 'L3' } },
      { [OVERRIDES]: { 'tenant.delete': 'L2' } },
    ],
    ['an L3 override removed', { [OVERRIDES]: { 'tenant.delete': 'L3' } }, { [OVERRIDES]: {} }],
    ['the L3 override map cleared', { [OVERRIDES]: { 'tenant.delete': 'L3' } }, {}],
    [
      'an explicit level below the one an operation took from another',
      { [OVERRIDES]: { 'federation.trust.update': 'L3' } },
      { [OVERRIDES]: { 'federation.trust.update': 'L3', 'federation.trust.activate': 'L2' } },
    ],
    ['overrides replaced by something unreadable', {}, { [OVERRIDES]: 'L3' }],
    [
      'an unreadable override level replaced',
      { [OVERRIDES]: { 'tenant.delete': 'L9' } },
      { [OVERRIDES]: { 'tenant.delete': 'L3' } },
    ],
    ['* replaced by a list', {}, { [ROLES]: ['ar_admin'] }],
    ['the list emptied over the default', {}, { [ROLES]: [] }],
    ['a list emptied', { [ROLES]: ['ar_admin'] }, { [ROLES]: [] }],
    ['a role removed', { [ROLES]: ['a', 'b'] }, { [ROLES]: ['a'] }],
    ['a role swapped', { [ROLES]: ['a'] }, { [ROLES]: ['b'] }],
    ['an unreadable list replaced', { [ROLES]: 'a' }, { [ROLES]: ['*'] }],
    ['an unreadable list cleared', { [ROLES]: [1] }, {}],
    ['a list made unreadable', {}, { [ROLES]: ['*', '*'] }],
    ['a list disabled', { [ROLES]: ['a'] }, { [ROLES]: '__DISABLED__' }],
    ['the top rank no longer included', { [TOP]: true }, { [TOP]: false }],
    ['the top rank setting cleared', { [TOP]: true }, {}],
    ['the top rank setting disabled', { [TOP]: true }, { [TOP]: '__DISABLED__' }],
    ['the top rank setting unreadable', {}, { [TOP]: 'yes' }],
    ['an unreadable top rank setting turned on', { [TOP]: 'yes' }, { [TOP]: true }],
    ['peers allowed', {}, { [RANK]: 'peers_allowed' }],
    ['peers no longer allowed', { [RANK]: 'peers_allowed' }, { [RANK]: 'higher_only' }],
    ['peers setting cleared', { [RANK]: 'peers_allowed' }, {}],
    ['an unreadable rank replaced', { [RANK]: 'any' }, { [RANK]: 'higher_only' }],
    ['the range narrowed', {}, { [SCOPE]: 'operator_groups' }],
    ['the range widened', { [SCOPE]: 'operator_groups' }, { [SCOPE]: 'tenant' }],
    ['the range setting cleared', { [SCOPE]: 'operator_groups' }, {}],
    ['the range setting disabled', {}, { [SCOPE]: '__DISABLED__' }],
    ['the use window above the default', {}, { [WINDOW]: 901 }],
    ['the use window increased', { [WINDOW]: 60 }, { [WINDOW]: 61 }],
    ['a shorter use window cleared', { [WINDOW]: 60 }, {}],
    ['the use window unreadable', {}, { [WINDOW]: '60' }],
    ['the use window out of range', {}, { [WINDOW]: 1 }],
    ['an unreadable use window replaced', { [WINDOW]: 'x' }, { [WINDOW]: 60 }],
    ['the use window disabled', {}, { [WINDOW]: '__DISABLED__' }],
    ['the request lifetime above the default', {}, { [TTL]: 3601 }],
    ['a shorter request lifetime cleared', { [TTL]: 300 }, {}],
    ['an unreadable request lifetime cleared', { [TTL]: 1.5 }, {}],
    ['more open requests than the default', {}, { [OPEN]: 4 }],
    ['a lower open-request limit cleared', { [OPEN]: 1 }, {}],
    ['one number up while the others go down', {}, { [TTL]: 300, [WINDOW]: 60, [OPEN]: 4 }],
  ])('needs the step-up: %s', (_name, before, after) => {
    expect(decide(before, after)).toMatchObject(RELAX);
  });

  it.each([
    [
      'an override raised to L3',
      { [OVERRIDES]: { 'tenant.delete': 'L2' } },
      { [OVERRIDES]: { 'tenant.delete': 'L3' } },
    ],
    ['an override added', {}, { [OVERRIDES]: { 'tenant.backup.export': 'L3' } }],
    ['a role added', { [ROLES]: ['a'] }, { [ROLES]: ['a', 'b'] }],
    ['a list reordered', { [ROLES]: ['a', 'b'] }, { [ROLES]: ['b', 'a'] }],
    ['a list replaced by *', { [ROLES]: ['a'] }, { [ROLES]: ['*'] }],
    ['a list cleared back to *', { [ROLES]: ['a'] }, {}],
    ['an empty list filled', { [ROLES]: [] }, { [ROLES]: ['a'] }],
    ['the default list saved', {}, { [ROLES]: ['*'] }],
    ['the top rank included', {}, { [TOP]: true }],
    ['the default top rank saved', {}, { [TOP]: false }],
    ['the default rank saved', {}, { [RANK]: 'higher_only' }],
    ['the default range saved', {}, { [SCOPE]: 'tenant' }],
    ['the default range cleared', { [SCOPE]: 'tenant' }, {}],
    ['an unreadable value left as it is', { [RANK]: 'any' }, { [RANK]: 'any' }],
    ['the request numbers lowered', {}, { [TTL]: 300, [WINDOW]: 60, [OPEN]: 1 }],
    ['the default request numbers saved', {}, { [TTL]: 3600, [WINDOW]: 900, [OPEN]: 3 }],
    ['higher request numbers cleared', { [TTL]: 86400, [WINDOW]: 3600, [OPEN]: 20 }, {}],
    ['an unreadable number left as it is', { [TTL]: 'x' }, { [TTL]: 'x' }],
  ])('needs no step-up: %s', (_name, before, after) => {
    expect(decide(before, after)).toEqual({ kind: 'none' });
  });

  it('judges a cleared value against what the scope inherits', () => {
    expect(
      decideStepUpSettings({
        scopeType: 'tenant',
        before: { [TOP]: true },
        after: {},
        inherited: { [TOP]: true },
      })
    ).toEqual({ kind: 'none' });
    const cleared = (inherited: number) =>
      decideStepUpSettings({
        scopeType: 'tenant',
        before: { [WINDOW]: 600 },
        after: {},
        inherited: { [WINDOW]: inherited },
      });
    expect(cleared(300)).toEqual({ kind: 'none' });
    expect(cleared(1200)).toMatchObject(RELAX);
  });

  it('names each weakened setting in the step-up parameters', () => {
    expect(decide({ [TOP]: true }, { [ROLES]: ['a'], [RANK]: 'peers_allowed' })).toEqual({
      ...RELAX,
      params: {
        scope: 'tenant',
        admin_step_up_l3_applies_to_roles: ['a'],
        admin_step_up_l3_include_top_rank: false,
        admin_step_up_l3_approver_rank: 'peers_allowed',
      },
    });
    expect(decide({ [WINDOW]: 60 }, { [TTL]: 7200, [OPEN]: 5 })).toEqual({
      ...RELAX,
      params: {
        scope: 'tenant',
        admin_step_up_l3_request_ttl_seconds: 7200,
        admin_step_up_l3_approval_use_window_seconds: 900,
        admin_step_up_l3_max_open_requests: 5,
      },
    });
  });

  it('names the operations whose level goes down, and only those', () => {
    const outcome = decide(
      { [OVERRIDES]: { 'client.trust.activate': 'L3', 'sessions.revoke_all': 'L2' } },
      { [OVERRIDES]: { 'client.trust.activate': 'L2', 'tenant.delete': 'L3' } }
    );
    expect(outcome).toMatchObject({
      params: {
        admin_step_up_overrides_lowered: {
          'client.trust.activate': 'L3→L2',
          'sessions.revoke_all': 'L2→L1',
        },
      },
    });
  });

  it('counts the approver-protecting operations only when the last L3 goes', () => {
    const both = { [OVERRIDES]: { 'tenant.delete': 'L3', 'client.trust.activate': 'L3' } };
    const one = { [OVERRIDES]: { 'tenant.delete': 'L3' } };
    expect(decide(both, one)).toMatchObject({
      ...RELAX,
      params: { admin_step_up_overrides_lowered: { 'client.trust.activate': 'L3→L2' } },
    });
    // Taking L3 into use raises them, which relaxes nothing.
    expect(decide({}, one)).toEqual({ kind: 'none' });
    expect(decide({ [OVERRIDES]: { 'admin.role.revoke': 'L2' } }, both)).toMatchObject(RELAX);
  });

  it('is not only a second-factor widening when the approval policy is weakened too', () => {
    const outcome = decide(
      {},
      {
        'security.admin_second_factor_allowed_kinds': ['hardware', 'totp'],
        [RANK]: 'peers_allowed',
      }
    );
    expect(outcome).toMatchObject(RELAX);
    expect(outcome).not.toHaveProperty('widensKindsOnly');
  });

  it.each([ROLES, TOP, RANK, SCOPE, WINDOW, TTL, OPEN])('looks at a PATCH that names %s', (key) => {
    for (const body of [{ set: { [key]: true } }, { clear: [key] }, { disable: [key] }]) {
      expect(patchTouchesStepUpSettings({ ifMatch: '', ...body })).toBe(true);
    }
  });
});

describe('what an approver is shown of a settings change', () => {
  const summaryOf = (before: Record<string, unknown>, after: Record<string, unknown>) => {
    const outcome = decide(before, after);
    if (outcome.kind !== 'gate') throw new Error('not gated');
    return stepUpSettingsSummary(outcome.params);
  };

  it('names each weakened setting and its new value', () => {
    expect(
      summaryOf(
        { [OVERRIDES]: { 'client.trust.activate': 'L3' }, [TOP]: true },
        {
          [OVERRIDES]: { 'client.trust.activate': 'L2', 'tenant.delete': 'L3' },
          [ROLES]: ['a', 'b'],
          [RANK]: 'peers_allowed',
          [TTL]: 7200,
          'security.admin_second_factor_allowed_kinds': ['totp', 'hardware'],
        }
      )
    ).toEqual({
      scope: 'tenant',
      overrides_lowered: 'client.trust.activate: L3→L2',
      overrides: 'client.trust.activate: L2; tenant.delete: L3',
      applies_to_roles: 'a, b',
      include_top_rank: false,
      approver_rank: 'peers_allowed',
      request_ttl_seconds: 7200,
      second_factor_allowed_kinds: 'hardware, totp',
    });
  });

  it('says when a setting is emptied', () => {
    expect(summaryOf({ [OVERRIDES]: { 'tenant.delete': 'L3' } }, {})).toEqual({
      scope: 'tenant',
      // With the last L3 gone, the operations that protect approvers fall back too.
      overrides_lowered: [
        'tenant.delete: L3→L2',
        'admin.role.revoke: L3→L2',
        'admin_step_up.policy.relax: L3→L2',
        'admin.account.suspend: L3→L0',
        'admin.account.delete: L3→L0',
        // The rest, one more here, is counted where the text would get too long.
        'admin.role.update: L3→L0 (+1)',
      ].join('; '),
      overrides: '-',
    });
    expect(summaryOf({}, { [ROLES]: [] })).toMatchObject({ applies_to_roles: '-' });
  });

  it('covers the other guarded settings, without digests', () => {
    expect(summaryOf({}, { 'audit.check_api_retention_days': 1 })).toEqual({
      scope: 'tenant',
      retention_days: 'audit.check_api_retention_days: 1',
    });
    expect(
      stepUpSettingsSummary({
        'admin_invitations.code_handoff_enabled': true,
        audit_profile_id: 'eu',
        retention: null,
        delivery_sha256: 'abc',
        target_sha256: ['abc'],
      })
    ).toEqual({ code_handoff_enabled: true, audit_profile_id: 'eu', retention: '-' });
  });

  it('cuts what is too long and says how much is missing', () => {
    const roles = Array.from({ length: 40 }, (_, index) => `role-${index + 10}`);
    const cut = String(
      stepUpSettingsSummary({ admin_step_up_l3_applies_to_roles: roles }).applies_to_roles
    );
    expect(cut.length).toBeLessThan(210);
    expect(cut).toMatch(/^role-10, .*\(\+\d+\)$/u);
    const many = Object.fromEntries(roles.map((role) => [role, 1]));
    const summary = stepUpSettingsSummary(many);
    expect(Object.keys(summary)).toHaveLength(16);
    expect(summary.not_shown).toBe(25);
  });
});
