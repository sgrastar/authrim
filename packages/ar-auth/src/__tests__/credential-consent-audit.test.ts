import { describe, expect, it, vi } from 'vitest';
import { IDENTITY_CREDENTIAL_CONFIGURATION_ID, type DatabaseAdapter } from '@authrim/ar-lib-core';
import { writeCredentialConsentAudit } from '../credential-consent-shared';

describe('writeCredentialConsentAudit', () => {
  it('binds explicit mDL configurationId to resource_id in core_audit_events', async () => {
    const execute = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rowsAffected: 1,
      success: true,
    }));
    const adapter = { execute } as unknown as DatabaseAdapter;

    await writeCredentialConsentAudit(adapter, {
      id: 'audit-1',
      tenantId: 'tenant-1',
      event: 'credential.consent.granted',
      userId: 'user-1',
      walletClientId: 'wallet-1',
      requestId: 'req-1',
      configurationId: 'org.iso.18013.5.1.mDL',
      payload: { claims: ['family_name'] },
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const [sql, params] = execute.mock.calls[0]!;
    expect(sql).toContain('INSERT INTO core_audit_events');
    expect(params?.[2]).toBe('credential.consent.granted');
    expect(params?.[3]).toBe('success');
    expect(params?.[8]).toBe('org.iso.18013.5.1.mDL');
  });

  it('defaults resource_id to IDENTITY_CREDENTIAL_CONFIGURATION_ID when configurationId is omitted', async () => {
    const execute = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rowsAffected: 1,
      success: true,
    }));
    const adapter = { execute } as unknown as DatabaseAdapter;

    await writeCredentialConsentAudit(adapter, {
      id: 'audit-2',
      tenantId: 'tenant-1',
      event: 'credential.consent.denied',
      userId: 'user-1',
      walletClientId: 'wallet-1',
      payload: { reason: 'user_denied' },
    });

    const [, params] = execute.mock.calls[0]!;
    expect(params?.[2]).toBe('credential.consent.denied');
    expect(params?.[3]).toBe('denied');
    expect(params?.[8]).toBe(IDENTITY_CREDENTIAL_CONFIGURATION_ID);
  });
});
