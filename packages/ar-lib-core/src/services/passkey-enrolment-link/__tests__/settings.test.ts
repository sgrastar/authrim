import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockResolve } = vi.hoisted(() => ({ mockResolve: vi.fn() }));

vi.mock('../../effective-settings', () => ({
  resolveEffectiveSettings: mockResolve,
}));

import { resolveEnrolmentLinkTtlSeconds, resolveEnrolmentMinIssuedAtMs } from '../settings';
import { EnrolmentSettingsUnavailableError } from '../types';
import { CREDENTIAL_ENROLMENT_SETTINGS_META } from '../../../types/settings/credential-enrolment';
import { readSettingEnvValue } from '../../../utils/settings-manager';

const env = {} as never;

describe('resolveEnrolmentLinkTtlSeconds', () => {
  beforeEach(() => mockResolve.mockReset());

  it('reads the tenant’s credential-enrolment setting', async () => {
    mockResolve.mockResolvedValueOnce({ 'credential-enrolment.link_ttl_seconds': 600 });
    await expect(resolveEnrolmentLinkTtlSeconds(env, 'tenant-a')).resolves.toBe(600);
    expect(mockResolve).toHaveBeenCalledWith(env, 'credential-enrolment', { tenantId: 'tenant-a' });
  });

  it.each([
    ['below the minimum', 299],
    ['above the maximum', 604_801],
    ['not a whole number', 600.5],
    ['not a number', '600'],
    ['absent', undefined],
  ])('falls back to the default for a value %s', async (_label, value) => {
    mockResolve.mockResolvedValueOnce({ 'credential-enrolment.link_ttl_seconds': value });
    await expect(resolveEnrolmentLinkTtlSeconds(env, 'tenant-a')).resolves.toBe(86_400);
  });

  it('uses the shortest lifetime when the settings cannot be read', async () => {
    mockResolve.mockRejectedValueOnce(new Error('kv down'));
    await expect(resolveEnrolmentLinkTtlSeconds(env, 'tenant-a')).resolves.toBe(300);
  });
});

describe('resolveEnrolmentMinIssuedAtMs', () => {
  beforeEach(() => mockResolve.mockReset());

  it('reads the tenant’s fence', async () => {
    mockResolve.mockResolvedValueOnce({
      'credential-enrolment.min_issued_at_ms': 1_800_000_000_000,
    });
    await expect(resolveEnrolmentMinIssuedAtMs(env, 'tenant-a')).resolves.toBe(1_800_000_000_000);
  });

  it.each([
    ['negative', -1],
    ['not a whole number', 1.5],
    ['not a number', '5'],
    ['absent', undefined],
  ])('falls back to 0 for a value %s', async (_label, value) => {
    mockResolve.mockResolvedValueOnce({ 'credential-enrolment.min_issued_at_ms': value });
    await expect(resolveEnrolmentMinIssuedAtMs(env, 'tenant-a')).resolves.toBe(0);
  });

  it('fails closed when the settings cannot be read', async () => {
    mockResolve.mockRejectedValueOnce(new Error('kv down'));
    await expect(resolveEnrolmentMinIssuedAtMs(env, 'tenant-a')).rejects.toBeInstanceOf(
      EnrolmentSettingsUnavailableError
    );
  });
});

describe('credential-enrolment environment values', () => {
  const ttl = CREDENTIAL_ENROLMENT_SETTINGS_META['credential-enrolment.link_ttl_seconds'];

  it('reads a link lifetime only when the whole value is a number in range', () => {
    const read = (raw: string) =>
      readSettingEnvValue({ CREDENTIAL_ENROLMENT_LINK_TTL_SECONDS: raw }, ttl);
    expect(read('3600')).toBe(3600);
    expect(read('3600junk')).toBeUndefined();
    expect(read('299')).toBeUndefined();
    expect(read('604801')).toBeUndefined();
  });
});
