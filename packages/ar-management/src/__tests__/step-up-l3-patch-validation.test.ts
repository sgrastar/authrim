import { describe, expect, it } from 'vitest';
import { ALL_CATEGORY_META, validateSettingValue } from '@authrim/ar-lib-core';
import { validateCategoryPatch } from '../routes/settings-v2/patch-validation';

const ROLES = 'security.admin_step_up_l3_applies_to_roles';
const TOP = 'security.admin_step_up_l3_include_top_rank';
const RANK = 'security.admin_step_up_l3_approver_rank';
const SCOPE = 'security.admin_step_up_l3_approver_scope';

const problem = (set: Record<string, unknown>) =>
  validateCategoryPatch('security', { ifMatch: '', set });

describe('two-person approval settings in a security PATCH', () => {
  it.each([
    [ROLES, '*'],
    [ROLES, null],
    [ROLES, [1]],
    [ROLES, ['']],
    [ROLES, [' a']],
    [ROLES, ['a', 'a']],
    [ROLES, Array.from({ length: 51 }, (_, index) => `role_${index}`)],
    [TOP, 'true'],
    [TOP, 1],
    [TOP, null],
    [RANK, 'any'],
    [RANK, true],
    [SCOPE, 'global'],
    [SCOPE, null],
  ])('refuses %s = %j', (key, value) => {
    expect(problem({ [key]: value })).toContain(key);
  });

  it.each([
    [ROLES, ['*']],
    [ROLES, []],
    [ROLES, ['ar_admin', 'ar_super_admin']],
    [TOP, true],
    [TOP, false],
    [RANK, 'higher_only'],
    [RANK, 'peers_allowed'],
    [SCOPE, 'tenant'],
    [SCOPE, 'operator_groups'],
  ])('accepts %s = %j', (key, value) => {
    expect(problem({ [key]: value })).toBeNull();
  });

  // The numbers need no check of their own: the settings manager refuses them by their metadata.
  it.each([
    ['security.admin_step_up_l3_request_ttl_seconds', 300, 86400],
    ['security.admin_step_up_l3_approval_use_window_seconds', 60, 3600],
    ['security.admin_step_up_l3_max_open_requests', 1, 20],
  ] as const)('holds %s to whole numbers from %d to %d', (key, min, max) => {
    const meta = ALL_CATEGORY_META.security.settings[key];
    for (const value of [min, max]) {
      expect(validateSettingValue(key, value, meta).valid).toBe(true);
    }
    for (const value of [min - 1, max + 1, min + 0.5, String(min), null]) {
      expect(validateSettingValue(key, value, meta).valid, String(value)).toBe(false);
    }
  });
});
